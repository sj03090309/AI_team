import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { REVIEW_COMMENTS_HEADING, formatReviewComments, type Artifact, type WsEvent } from '@aiteam/shared';
import {
  commentKey,
  parseUnifiedDiff,
  rawLineTone,
  readDrafts,
  reviewFilesOf,
  reviewStorageKey,
  rowTarget,
  toRequestComments,
  upsertDraft,
  type DraftComment,
} from '../src/components/journey/reviewModel';
import { createDemoEngine } from '../src/demo/engine';
import { IDS } from '../src/demo/fixture';
import { createDemoFetch } from '../src/demo/network';
import { installStorage, json, stubFetch } from './helpers';

const localStore = installStorage('localStorage');
const { useReviewStore } = await import('../src/store/reviewStore');
const { sendReviewComments } = await import('../src/api/client');

const MODIFIED = [
  'diff --git a/src/api.ts b/src/api.ts',
  'index 1111111..2222222 100644',
  '--- a/src/api.ts',
  '+++ b/src/api.ts',
  '@@ -10,4 +10,5 @@ export function load() {',
  '   const a = 1;',
  '-  const b = 2;',
  '+  const b = 3;',
  '+  const c = 4;',
  ' ',
  '   return a;',
  '@@ -40 +41 @@',
  '-old()',
  '+next()',
  '\\ No newline at end of file',
].join('\n');

const NEW_FILE = [
  'diff --git a/web/New File.tsx b/web/New File.tsx',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/web/New File.tsx',
  '@@ -0,0 +1,2 @@',
  '+export const x = 1;',
  '+',
].join('\n');

const OTHERS = [
  'diff --git a/gone.txt b/gone.txt',
  'deleted file mode 100644',
  'index 4444444..0000000',
  '--- a/gone.txt',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-bye',
  'diff --git a/old/name.ts b/new/name.ts',
  'similarity index 90%',
  'rename from old/name.ts',
  'rename to new/name.ts',
  'diff --git a/logo.png b/logo.png',
  'index 5555555..6666666 100644',
  'Binary files a/logo.png and b/logo.png differ',
].join('\n');

describe('git patch → numbered lines (M56-②)', () => {
  test('modified file: both sides numbered from the hunk header, blank context (" ") and "no newline" kept', () => {
    const [file] = parseUnifiedDiff(MODIFIED);
    assert.equal(file.path, 'src/api.ts');
    assert.equal(file.change, 'modified');
    assert.equal(file.added, 3);
    assert.equal(file.removed, 2);
    const lines = file.rows.map((r) => [r.kind, r.oldLine, r.newLine, r.text]);
    assert.deepEqual(lines, [
      ['hunk', null, null, '@@ -10,4 +10,5 @@ export function load() {'],
      ['ctx', 10, 10, '  const a = 1;'],
      ['del', 11, null, '  const b = 2;'],
      ['add', null, 11, '  const b = 3;'],
      ['add', null, 12, '  const c = 4;'],
      ['ctx', 12, 13, ''],
      ['ctx', 13, 14, '  return a;'],
      ['hunk', null, null, '@@ -40 +41 @@'],
      ['del', 40, null, 'old()'],
      ['add', null, 41, 'next()'],
      ['note', null, null, '\\ No newline at end of file'],
    ]);
  });

  test('new, deleted, renamed and binary files; a path with spaces', () => {
    const files = parseUnifiedDiff(`${NEW_FILE}\n${OTHERS}`);
    assert.deepEqual(
      files.map((f) => [f.path, f.change, f.oldPath, f.binary]),
      [
        ['web/New File.tsx', 'added', null, false],
        ['gone.txt', 'deleted', null, false],
        ['new/name.ts', 'renamed', 'old/name.ts', false],
        ['logo.png', 'modified', null, true],
      ],
    );
    assert.deepEqual(
      files[0].rows.filter((r) => r.kind === 'add').map((r) => r.newLine),
      [1, 2],
    );
    assert.equal(files[1].rows[1].oldLine, 1);
  });

  test('a name containing " b/" is split by the matching halves of the header', () => {
    const [f] = parseUnifiedDiff('diff --git a/x b/y.ts b/x b/y.ts\nBinary files differ');
    assert.equal(f.path, 'x b/y.ts');
  });

  test('a patch cut by the storage cap ends in a note, not a phantom line', () => {
    const cut = `${MODIFIED.split('\n').slice(0, 7).join('\n')}\n\n… 변경이 너무 커서 여기까지만 저장했어요.`;
    const [file] = parseUnifiedDiff(cut);
    const last = file.rows[file.rows.length - 1];
    assert.equal(last.kind, 'note');
    assert.match(last.text, /너무 커서/);
    assert.equal(file.rows.filter((r) => r.kind === 'ctx').length, 1);
  });

  test('no header, no files; TeamChat colours stay as they were', () => {
    assert.deepEqual(parseUnifiedDiff(''), []);
    assert.deepEqual(parseUnifiedDiff('random text'), []);
    assert.deepEqual(
      ['+a', '-b', '+++ b/x', '--- a/x', '@@ -1 +1 @@', 'diff --git a/x b/x', ' c', ''].map(rawLineTone),
      ['add', 'del', 'meta', 'meta', 'hunk', 'meta', 'ctx', 'ctx'],
    );
  });
});

function code(id: string, type: Artifact['type'], createdAt: string, filesChanged: string[], patch: string): Artifact {
  return {
    id,
    runId: 'r1',
    type,
    producedBy: 'backend',
    parentIds: [],
    createdAt,
    payload: { summary: id, baseSha: 'a', commitSha: 'b', filesChanged, patch },
  };
}

describe('every code stage of a run, merged per file', () => {
  test('same file across stages keeps one part per stage; listed-only files have no body', () => {
    const files = reviewFilesOf([
      code('rw', 'rework', '2026-12-06T02:00:00Z', ['src/api.ts'], MODIFIED),
      { id: 'p', runId: 'r1', type: 'plan', producedBy: 'pm', parentIds: [], createdAt: '2026-12-06T00:00:00Z', payload: { summary: '' } },
      code('d1', 'diff', '2026-12-06T01:00:00Z', ['src/api.ts', 'huge.json'], MODIFIED),
    ]);
    assert.deepEqual(
      files.map((f) => [f.path, f.parts.map((p) => [p.artifactId, p.diff ? 'diff' : null]), f.added, f.removed, f.commentable]),
      [
        ['src/api.ts', [['d1', 'diff'], ['rw', 'diff']], 6, 4, true],
        ['huge.json', [['d1', null]], 0, 0, true],
      ],
    );
  });
});

describe('comments', () => {
  const draft = (over: Partial<DraftComment> = {}): DraftComment => ({
    key: commentKey('d1', 'src/api.ts', 'new', 11),
    artifactId: 'd1',
    file: 'src/api.ts',
    line: 11,
    side: 'new',
    lineText: '  const b = 3;',
    text: '3이 맞나요?',
    ...over,
  });

  test('a row points at the new line, or the old one for a removed line', () => {
    const rows = parseUnifiedDiff(MODIFIED)[0].rows;
    assert.deepEqual(rows.map(rowTarget).slice(0, 4), [null, { side: 'new', line: 10 }, { side: 'old', line: 11 }, { side: 'new', line: 11 }]);
  });

  test('upsert replaces by key in place, empty text removes, request drops UI fields', () => {
    let list = upsertDraft([], draft());
    list = upsertDraft(list, draft({ key: 'k2', line: 12, text: ' 둘째 ' }));
    list = upsertDraft(list, draft({ text: '고친 코멘트' }));
    assert.deepEqual(list.map((c) => [c.key === 'k2' ? 'k2' : 'k1', c.text]), [['k1', '고친 코멘트'], ['k2', '둘째']]);
    assert.deepEqual(toRequestComments(list)[0], { file: 'src/api.ts', line: 11, side: 'new', lineText: '  const b = 3;', text: '고친 코멘트' });
    assert.equal(upsertDraft(list, draft({ text: '  ' })).length, 1);
  });

  test('saved drafts are read back defensively', () => {
    assert.deepEqual(readDrafts(null), []);
    assert.deepEqual(readDrafts('{bad'), []);
    assert.deepEqual(readDrafts('{"a":1}'), []);
    const good = draft();
    assert.deepEqual(readDrafts(JSON.stringify([good, { ...good, line: 0 }, { ...good, side: 'x' }, 7])), [good]);
  });

  test('prompt: heading, file:line `text` → comment, grouped by file then line, note last', () => {
    const text = formatReviewComments(
      [
        { file: 'web/App.tsx', line: 9, side: 'new', lineText: 'const s = `${a}`;', text: '템플릿 대신\n그냥 문자열로' },
        { file: 'src/api.ts', line: 42, side: 'new', lineText: '   return   a; ', text: '왜 a죠?' },
        { file: 'web/App.tsx', line: 3, side: 'old', lineText: 'old()', text: '되살려 주세요' },
        { file: 'web/App.tsx', line: 4, side: 'new', lineText: '', text: '빈 줄 빼 주세요' },
      ],
      '  전체적으로 깔끔하게  ',
    );
    assert.ok(text.startsWith(`${REVIEW_COMMENTS_HEADING}\n\n`));
    const bullets = text.split('\n').filter((l) => l.startsWith('- ') || l.startsWith('  '));
    assert.deepEqual(bullets, [
      '- web/App.tsx:3 (지운 줄) `old()` → 되살려 주세요',
      '- web/App.tsx:4 (빈 줄) → 빈 줄 빼 주세요',
      '- web/App.tsx:9 `` const s = `${a}`; `` → 템플릿 대신',
      '  그냥 문자열로',
      '- src/api.ts:42 `return a;` → 왜 a죠?',
    ]);
    assert.ok(text.endsWith('### 오너의 전체 메모\n전체적으로 깔끔하게'));
    assert.ok(!formatReviewComments([{ file: 'a', line: 1, side: 'new', lineText: 'x', text: 'y' }]).includes('전체 메모'));
  });

  test('a very long line is shortened in the prompt', () => {
    const text = formatReviewComments([{ file: 'a.ts', line: 1, side: 'new', lineText: 'x'.repeat(500), text: '길어요' }]);
    assert.match(text, /`x{160}…`/);
  });
});

describe('review store (survives closing the journey; saved per run)', () => {
  test('hydrates from localStorage once, persists writes, clear removes the key', () => {
    const saved: DraftComment = {
      key: 'k',
      artifactId: 'd1',
      file: 'a.ts',
      line: 2,
      side: 'new',
      lineText: 'x',
      text: '예전 코멘트',
    };
    localStore.setItem(reviewStorageKey('run-a'), JSON.stringify([saved]));
    const s = useReviewStore.getState();
    // A write before the view hydrated still keeps what was saved.
    s.save('run-a', { ...saved, key: 'k2', line: 3, text: '새 코멘트' });
    assert.deepEqual(useReviewStore.getState().byRun['run-a'].map((c) => c.text), ['예전 코멘트', '새 코멘트']);
    assert.equal(readDrafts(localStore.getItem(reviewStorageKey('run-a'))).length, 2);

    s.remove('run-a', 'k');
    assert.deepEqual(readDrafts(localStore.getItem(reviewStorageKey('run-a'))).map((c) => c.key), ['k2']);
    s.clear('run-a');
    assert.equal(localStore.getItem(reviewStorageKey('run-a')), null);
    assert.deepEqual(useReviewStore.getState().byRun['run-a'], []);
    // Other runs are untouched.
    s.hydrate('run-b');
    assert.deepEqual(useReviewStore.getState().byRun['run-b'], []);
  });
});

describe('client + demo', () => {
  test('sendReviewComments posts the body and surfaces the server’s Korean error', async () => {
    const calls = stubFetch((url) =>
      url.endsWith('/t1/review-comments')
        ? json({ task: { id: 't2' }, acceptedParent: false, prUrl: null, publishError: null }, 201)
        : json({ error: '이 폴더에 더 최근 작업이 있어요.' }, 409),
    );
    const body = { comments: [{ file: 'a.ts', line: 1, side: 'new' as const, lineText: 'x', text: 'y' }], note: '메모' };
    const res = await sendReviewComments('t1', body);
    assert.equal(res.task.id, 't2');
    assert.deepEqual(calls[0], { url: '/api/tasks/t1/review-comments', method: 'POST', body });
    await assert.rejects(sendReviewComments('t9', body), /더 최근 작업/);
  });

  test('demo: the 봐주세요 task shows its diff, and the button answers like the server', async () => {
    const engine = createDemoEngine({ now: () => Date.UTC(2026, 11, 6, 3), autoLoop: false, emitDelayMs: 0 });
    const events: WsEvent[] = [];
    engine.subscribe((e) => events.push(e));
    const base = new URL('http://demo.test/');
    const f = createDemoFetch(engine, { base });
    const get = async (path: string) => (await f(`${base.origin}${path}`)).json();
    const post = async (path: string, body: unknown) => {
      const res = await f(`${base.origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };

    const { artifacts } = (await get(`/api/runs/${IDS.reviewRun}/artifacts`)) as { artifacts: Artifact[] };
    const files = reviewFilesOf(artifacts);
    assert.ok(files.length > 0, '데모 작업에도 바뀐 코드가 보여야 해요');
    const withLines = files.find((x) => x.parts.some((p) => p.diff?.rows.some((r) => rowTarget(r))));
    assert.ok(withLines, '줄 번호가 있는 diff가 하나는 있어야 해요');

    const res = await post(`/api/tasks/${IDS.reviewTask}/review-comments`, {
      comments: [{ file: withLines.path, line: 1, side: 'new', lineText: 'x', text: '여기를 고쳐 주세요' }],
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.acceptedParent, true);
    assert.equal(res.body.task.parentTaskId, IDS.reviewTask);
    assert.ok(res.body.task.prompt.includes(REVIEW_COMMENTS_HEADING));
    assert.ok(events.some((e) => e.type === 'task-queued' && e.taskId === res.body.task.id));
    // An empty set is refused, as on the server.
    const bad = await post(`/api/tasks/${IDS.reviewTask}/review-comments`, { comments: [] });
    assert.equal(bad.status, 400);
  });
});
