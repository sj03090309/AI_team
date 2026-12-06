import type { Task } from '@aiteam/shared';
import type { RunBrief } from '../../../api/client';
import type { ShellPage, StatusFilter } from '../../../store/shellStore';
import { folderLabels, folderMarks, type FolderMark, type GroupKey, type QueueRow } from '../../taskQueue/queueGroups';
import { folderSummaries } from '../../taskQueue/taskQueueModel';

/*
 * What the left column (M58) shows, as plain data: the status filters and
 * their counts, the folder rows, the page links. Pure — no React, no store —
 * so the numbers can be tested without a browser.
 */

export const STATUS_FILTERS: readonly { key: StatusFilter; label: string }[] = [
  { key: 'all', label: '전체' },
  { key: 'mine', label: '내 차례' },
  { key: 'run', label: '일하는 중' },
  { key: 'wait', label: '기다리는 중' },
  { key: 'done', label: '끝난 일' },
];

/** The five numbers beside the filters: the four groups, and all of them together. */
export function filterCounts(counts: Record<GroupKey, number>): Record<StatusFilter, number> {
  return { ...counts, all: counts.mine + counts.run + counts.wait + counts.done };
}

/** Rows of one folder (null = every folder) — the same cut the list makes, so a count and its list agree. */
export function rowsInFolder(rows: readonly QueueRow[], folder: string | null): QueueRow[] {
  return folder ? rows.filter((r) => r.task.workspacePath === folder) : [...rows];
}

/**
 * The folder the list is really narrowed to. A folder picked earlier that has
 * since lost all its tasks would otherwise hide everything with no way to see why.
 */
export function effectiveFolder(tasks: readonly Pick<Task, 'workspacePath'>[], folderFilter: string | null): string | null {
  return folderFilter && tasks.some((t) => t.workspacePath === folderFilter) ? folderFilter : null;
}

/** How many marks a folder row has room for; folderMarks lists the most pressing first. */
const MAX_MARKS = 2;

export interface FolderNavRow {
  path: string;
  /** What the owner calls the folder — the last name, with its parent only when two would read the same. */
  label: string;
  /** Glyph + count, most pressing first: something needs me, something stopped, something running. */
  marks: FolderMark[];
}

/** One row per folder that has tasks, busiest-for-the-owner first (see folderSummaries). */
export function folderNavRows(
  tasks: readonly Task[],
  blockedTaskIds: ReadonlySet<string>,
  runs: Record<string, RunBrief>,
): FolderNavRow[] {
  const summaries = folderSummaries([...tasks], blockedTaskIds, runs);
  const labels = folderLabels(summaries.map((f) => f.path));
  return summaries.map((f) => ({
    path: f.path,
    label: labels.get(f.path) ?? f.name,
    marks: folderMarks(f).slice(0, MAX_MARKS),
  }));
}

export interface PageLink {
  key: ShellPage;
  label: string;
  /** Which useMoreCounts number sits beside it, for the two pages that have one. */
  count?: 'schedules' | 'backlog';
}

/** The 더 보기 pages. 사무실 lives in the right column and 팀 대화 inside a task, so neither is here. */
export const PAGE_LINKS: readonly PageLink[] = [
  { key: 'schedules', label: '예약', count: 'schedules' },
  { key: 'backlog', label: '할 일 제안', count: 'backlog' },
  { key: 'lessons', label: '팀이 배운 것' },
  { key: 'study', label: '요즘 흐름 공부' },
  { key: 'achievements', label: '성과' },
  { key: 'phone', label: '휴대폰 알림' },
];
