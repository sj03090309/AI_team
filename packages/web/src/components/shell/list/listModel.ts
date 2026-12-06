import type { Task } from '@aiteam/shared';
import type { ShellPage, StatusFilter } from '../../../store/shellStore';
import { DONE_PREVIEW, groupRows, type GroupKey, type GroupView, type QueueRow } from '../../taskQueue/queueGroups';
import { folderNameOf } from './rowText';

/*
 * Which rows the task list (M58) draws and in what order: the status filter,
 * the folder, the search box, the folded 끝난 일. Plus the two small decisions
 * the list makes on its own — what to open first, and what a key press means.
 * Pure, so none of it needs a browser to be tested.
 */

/** The group names the owner reads — the old queue's 진행 중 / 대기 / 끝남, in the nav's words. */
export const LIST_LABEL: Record<GroupKey, string> = {
  mine: '내 차례',
  run: '일하는 중',
  wait: '기다리는 중',
  done: '끝난 일',
};

/** Every word of the query has to appear in the title, the request or the folder name — any case. */
export function matchesSearch(task: Pick<Task, 'title' | 'prompt' | 'workspacePath'>, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = `${task.title}\n${task.prompt}\n${folderNameOf(task.workspacePath)}`.toLowerCase();
  return words.every((w) => text.includes(w));
}

export interface ListOptions {
  statusFilter: StatusFilter;
  /** null = every folder. */
  folder: string | null;
  search: string;
  /** 끝난 일 opened up beyond its preview. */
  doneOpen: boolean;
}

export interface ListGroup extends GroupView {
  /** 끝난 일 with more rows than its preview — its header and "더 보기" fold it. */
  foldable: boolean;
}

/**
 * The groups to draw, in the order 내 차례 → 일하는 중 → 기다리는 중 → 끝난 일,
 * empty ones left out. `shown` is what is on screen: everything, except 끝난 일,
 * which shows its preview until opened — and everything while searching, since
 * a search that hides its own matches behind "더 보기" is not a search.
 */
export function buildListGroups(rows: readonly QueueRow[], opts: ListOptions): ListGroup[] {
  const query = opts.search.trim();
  const searched = query ? rows.filter((r) => matchesSearch(r.task, query)) : rows;
  return groupRows(searched, opts.folder, true)
    .filter((g) => opts.statusFilter === 'all' || g.key === opts.statusFilter)
    .map((g) => {
      if (g.key !== 'done') return { ...g, label: LIST_LABEL[g.key], shown: g.rows, hiddenCount: 0, foldable: false };
      const open = opts.doneOpen || query !== '';
      const shown = open ? g.rows : g.rows.slice(0, DONE_PREVIEW);
      return {
        ...g,
        label: LIST_LABEL.done,
        shown,
        hiddenCount: g.rows.length - shown.length,
        foldable: query === '' && g.rows.length > DONE_PREVIEW,
      };
    });
}

/** Task ids in the order they are drawn — what j/k walks over. */
export function visibleTaskIds(groups: readonly ListGroup[]): string[] {
  return groups.flatMap((g) => g.shown.map((r) => r.task.id));
}

export type InitialPick = { kind: 'task'; id: string } | { kind: 'page'; page: ShellPage };

/**
 * What to show when the page opens with nothing chosen: the first thing that
 * waits on the owner, else the first thing being worked on, else the form for
 * a new task. `groups` must be the unfiltered ones (groupRows over all rows).
 */
export function pickInitial(groups: readonly GroupView[]): InitialPick {
  const first = (key: GroupKey): QueueRow | undefined => groups.find((g) => g.key === key)?.rows[0];
  const row = first('mine') ?? first('run');
  return row ? { kind: 'task', id: row.task.id } : { kind: 'page', page: 'new' };
}

export type Shortcut = 'next' | 'prev' | 'nextArrow' | 'prevArrow' | 'enter' | 'new' | 'search';

/**
 * What a key press means in the list, or null. A letter is matched by its
 * physical key (`code`) when the typed character is not a Latin letter — with
 * the Korean input on, "j" arrives as "ㅓ", and the shortcut should still work.
 */
export function shortcutOf(key: string, code: string): Shortcut | null {
  switch (key) {
    case 'ArrowDown':
      return 'nextArrow';
    case 'ArrowUp':
      return 'prevArrow';
    case 'Enter':
      return 'enter';
    case '/':
      return 'search';
  }
  const letter = /^[a-z]$/i.test(key) ? key.toLowerCase() : code.startsWith('Key') ? code.slice(3).toLowerCase() : '';
  if (letter === 'j') return 'next';
  if (letter === 'k') return 'prev';
  if (letter === 'n') return 'new';
  return null;
}
